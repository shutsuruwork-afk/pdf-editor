// §14.6、§14.9.4。フォントで読む字とは別に、読み上げに使う文字列が命令にも入っている。
import { latin1 } from "../bytes";
import { OPERATORS, writeContent, type ContentOp } from "../content";
import type { ContentEdit } from "../edit/graphics";
import { Lexer } from "../lexer";
import { PdfDict, PdfName, PdfString, type PdfObject } from "../objects";
import type { TextChar, TextExecution, TextRun } from "../text/extract";
import { dictionary, type Scan } from "./graph";
import type { Changes } from "./layers";
import { possibleText, suspectText, type RemovalLocation } from "./report";

const labels = ["ActualText", "Alt", "E"];
const show = new Set(["Tj", "TJ", "'", '"']);

/** コメントもストリームに残る。文字列内の % やインライン画像をコメントと取り違えない。 */
function comments(scan: Scan, data: Uint8Array, ops: readonly ContentOp[], at: RemovalLocation): void {
  if (!data.includes(37)) return;
  const images = new Map(ops.filter(op => op.operator === "BI").map(op => [op.start, op.end]));
  const lx = new Lexer(data);
  while (lx.pos < data.length) {
    const start = lx.pos;
    lx.skipWhitespace();
    const space = data.subarray(start, lx.pos);
    if (space.includes(37)) {
      for (const { target } of scan.terms.matches(latin1(space))) scan.report.add("unsupported", { ...at, target });
      for (const { target } of scan.terms.matches(suspectText(space) ?? "")) scan.report.add("unsupported", { ...at, target });
    }
    const end = images.get(lx.pos);
    if (end !== undefined) lx.pos = end;
    else if (lx.next().type === "eof") break;
  }
}

function unknown(scan: Scan, item: PdfObject, site: RemovalLocation): void {
  if (item instanceof PdfString) {
    for (const text of possibleText(item)) {
      for (const { target } of scan.terms.matches(text)) scan.report.add("unsupported", { ...site, target });
    }
  } else if (item instanceof PdfDict) {
    for (const child of item.map.values()) unknown(scan, child, site);
  } else if (Array.isArray(item)) {
    for (const child of item) unknown(scan, child, site);
  }
}

/** 同じ辞書が /Properties から1回参照されていても、命令では何度でも使える。
 * たとえば本文と注釈の双方で使ったものを、本文を読んだ時点で消すと別の文脈まで変えてしまう。 */
export type Properties = Map<PdfDict, { site: RemovalLocation; writable: boolean }>;

export function finishProperties(scan: Scan, properties: Properties, complete: boolean): void {
  for (const [dict, { site, writable }] of properties) {
    const remove = complete && writable && !scan.shared(dict);
    for (const key of labels) scan.field(dict, key, site, remove ? "remove" : "review");
  }
}

export function marked(scan: Scan, page: number, execution: TextExecution, data: Uint8Array,
  ops: readonly ContentOp[], changes: Changes, properties: Properties): ContentEdit[] {
  const edits: ContentEdit[] = [];
  const site: RemovalLocation = { area: "marked-content", page, object: execution.form?.num ?? scan.pages[page]!.ref?.num };
  comments(scan, data, ops, { ...site, area: "other" });
  for (const op of ops) {
    if (op.operator !== "BDC" && op.operator !== "DP") {
      if (!show.has(op.operator)) unknown(scan, op.operands, site);
      continue;
    }
    const [tag, props] = op.operands;
    if (!(tag instanceof PdfName) || op.operands.length !== 2) {
      scan.report.add("unreadable", site);
      continue;
    }
    if (props instanceof PdfName) {
      const resources = dictionary(scan.doc, execution.resources?.get("Properties"));
      const named = dictionary(scan.doc, resources?.get(props.name));
      if (!named) scan.report.add("unreadable", site);
      else {
        const known = properties.get(named);
        if (known) {
          known.writable = false;
          for (const key of labels) scan.field(named, key, site, "review");
        } else properties.set(named, { site, writable: !execution.fromAnnotation });
      }
      continue;
    }
    if (!(props instanceof PdfDict)) {
      scan.report.add("unreadable", site);
      continue;
    }
    const copy = new PdfDict(new Map(props.map));
    for (const [key, v] of props.map) {
      if (!labels.includes(key) || !(v instanceof PdfString)) {
        unknown(scan, v, site);
        continue;
      }
      const hits = scan.textMatches(v, site);
      const exact = hits.find(hit => hit.kind === "exact");
      if (exact) {
        changes.sites.push({ ...site, target: exact.target });
        copy.map.delete(key);
      } else for (const hit of hits) {
        scan.report.add(hit.kind === "variant" ? "variant" : "partial", { ...site, target: hit.target });
      }
    }
    if (copy.map.size !== props.map.size) {
      const bytes = writeContent([{ ...op, operands: [tag, copy] }]);
      edits.push({ start: op.start, end: op.end, bytes });
    }
  }
  return edits;
}

/** 表示のための寛容な読み方が、余分な文字列や解釈できなかったコードを黙って捨てていないか。 */
export function accounted(data: Uint8Array, ops: ContentOp[], runs: readonly TextRun[], chars: readonly TextChar[]): boolean {
  const tail = new Lexer(data, ops.at(-1)?.end ?? 0);
  if (tail.next().type !== "eof") return false;
  let next = 0;
  for (const [index, { operator, operands }] of ops.entries()) {
    if (!OPERATORS.has(operator)) return false;
    if (!show.has(operator)) continue;
    const run = runs[next++];
    if (!run || run.op !== index) return false;
    let count = 0;
    if (operator === "TJ") {
      if (operands.length !== 1 || !Array.isArray(operands[0])) return false;
      for (const item of operands[0]) {
        if (item instanceof PdfString) count += item.bytes.length;
        else if (typeof item !== "number") return false;
      }
    } else {
      const last = operands.at(-1);
      if (!(last instanceof PdfString)) return false;
      if (operator === '"') {
        if (operands.length !== 3 || typeof operands[0] !== "number" || typeof operands[1] !== "number") return false;
      } else if (operands.length !== 1) return false;
      count = last.bytes.length;
    }
    for (let i = run.first; i < run.first + run.count; i++) count -= chars[i]!.glyph.length;
    if (count !== 0) return false;
  }
  return next === runs.length;
}
