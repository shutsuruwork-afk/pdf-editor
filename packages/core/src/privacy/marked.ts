// §14.6、§14.9.4。フォントで読む字とは別に、読み上げに使う文字列が命令にも入っている。
import { latin1 } from "../bytes";
import { writeContent, type ContentOp } from "../content";
import type { ContentEdit } from "../edit/graphics";
import { Lexer } from "../lexer";
import { PdfDict, PdfName, PdfString, type PdfObject } from "../objects";
import type { TextExecution } from "../text/extract";
import { dictionary, type Scan } from "./graph";
import type { Changes } from "./layers";
import { suspectText, textString, type RemovalLocation } from "./report";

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
    for (const text of [textString(item), suspectText(item.bytes)]) {
      if (text) for (const { target } of scan.terms.matches(text)) scan.report.add("unsupported", { ...site, target });
    }
  } else if (item instanceof PdfDict) {
    for (const child of item.map.values()) unknown(scan, child, site);
  } else if (Array.isArray(item)) {
    for (const child of item) unknown(scan, child, site);
  }
}

export function marked(scan: Scan, page: number, execution: TextExecution, data: Uint8Array,
  ops: readonly ContentOp[], changes: Changes, reliable: boolean): ContentEdit[] {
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
      else for (const key of labels) scan.field(named, key, site, !reliable || execution.fromAnnotation ? "review" : "remove");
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
      const text = textString(v);
      const other = suspectText(v.bytes);
      if (text === null || (other && other !== text)) {
        scan.report.add("unknown-encoding", site);
        continue;
      }
      const hits = scan.terms.matches(text);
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
