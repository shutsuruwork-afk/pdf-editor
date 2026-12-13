// 文字の表示順と、ストリームを何か所から使うかを切り離して数える。
// 資源の辞書からは1本しか参照されなくても、同じフォームを2度描くことがある。
import { pageContent, parseContent } from "../content";
import type { PdfDocument } from "../document";
import { originalGlyphs, patchContent, type PlacedGlyph } from "../edit/patch";
import { PdfError } from "../errors";
import { PdfStream } from "../objects";
import { forbidsEditing } from "../font/license";
import { TextExtractor, type PageText, type TextRun } from "../text/extract";
import type { Scan } from "./graph";
import { layers, type Changes } from "./layers";
import { accounted, finishProperties, marked, type Properties } from "./marked";

interface Pending extends Changes {
  readonly page: number;
  readonly streams: PdfStream[];
  readonly data: Uint8Array;
}

export function content(scan: Scan): void {
  const extractor = new TextExtractor(scan.doc);
  const count = new Map<PdfStream, number>();
  const pending: Pending[] = [];
  const properties: Properties = new Map();
  // 繰り返し描くフォーム（見出しや背景など）。命令は抽出器と共有し、展開したデータは
  // 小さいものだけを覚える。再利用の有無を判定するための実行回数は、別に数える。
  const decoded = new Map<PdfStream, Uint8Array>();
  let remaining = 8 * 1024 * 1024;
  let complete = true;
  for (const [page, entry] of scan.pages.entries()) {
    try {
      const text = extractor.page(entry.dict);
      if (text.images.some(image => image.kind === "inline")) scan.report.add("uninspected", { area: "image", page });
      const reliable = text.complete && text.problems.length === 0 && text.executions.every(e => !e.guessed);
      if (!reliable) {
        complete = false;
        scan.report.add("uncertain-text", { area: "text", page });
      }
      const changes = new Map<number, Changes>();
      const runs = new Map<number, TextRun[]>();
      for (const run of text.runs) {
        const group = runs.get(run.execution);
        if (group) group.push(run);
        else runs.set(run.execution, [run]);
      }
      layers(scan, page, text, changes);
      for (const [index, execution] of text.executions.entries()) {
        const streams: PdfStream[] = [];
        let data: Uint8Array;
        if (execution.stream) {
          streams.push(execution.stream);
          const known = decoded.get(execution.stream);
          data = known ?? scan.doc.decodeStream(execution.stream);
          if (!known && decoded.size < 1024 && data.length <= remaining) {
            decoded.set(execution.stream, data);
            remaining -= data.length;
          }
        } else {
          const root = pageContent(scan.doc, entry.dict);
          const original = scan.doc.resolve(entry.dict.get("Contents"));
          const n = Array.isArray(original) ? original.length : original ? 1 : 0;
          if (n !== root.parts.length) scan.report.add("unreadable", { area: "text", page });
          data = root.data;
          for (const part of root.parts) {
            const stream = scan.doc.resolve(part.ref);
            if (stream instanceof PdfStream) streams.push(stream);
          }
          if (streams.length !== n) {
            scan.report.add("unreadable", { area: "text", page });
            continue;
          }
        }
        for (const stream of streams) {
          count.set(stream, (count.get(stream) ?? 0) + 1);
          scan.readStreams.add(stream);
        }
        if (!streams.length || execution.guessed) continue;
        const form = execution.stream && extractor.formOps(execution.stream);
        if (typeof form === "string" || form?.guessed) {
          complete = false;
          scan.report.add("unreadable", { area: "text", page, object: scan.number(streams[0]!) });
          continue;
        }
        const ops = form?.ops ?? parseContent(data);
        const group = runs.get(index) ?? [];
        if (!accounted(data, ops, group, text.chars)) {
          complete = false;
          scan.report.add("uncertain-text", { area: "text", page, object: scan.number(streams[0]!) });
          continue;
        }
        const change: Changes = changes.get(index) ?? { omit: new Set(), sites: [] };
        const edits = marked(scan, page, execution, data, ops, change, properties);
        if (!change.sites.length) continue;
        // 2回目以降は書き戻しの候補自体を作らない。1回目の候補は全ページを見た後に退ける。
        if (streams.some(s => count.get(s)! > 1)) {
          for (const at of change.sites) scan.report.add("shared", at);
          continue;
        }
        // 書体の利用制限は OCR 層でも守る。後ろの字を置き直す場合も含め、制限があれば命令列を変えない。
        if (change.omit.size && group.some(r => forbidsEditing(r.font.permission))) {
          for (const site of change.sites) scan.report.add("permission", site);
          continue;
        }
        if (!reliable || execution.fromAnnotation || group.some(r => r.font.problems.length)) {
          for (const site of change.sites) scan.report.add("unsupported", site);
          continue;
        }
        const patches = new Map<TextRun, PlacedGlyph[]>();
        for (const run of group) {
          if (!contains(change.omit, run)) continue;
          patches.set(run, originalGlyphs(run, text.chars).filter(g => !change.omit.has(g.source!)));
        }
        const bytes = patchContent(data, ops, group, text.chars, patches, { edits });
        pending.push({ ...change, page, streams, data: bytes });
      }
    } catch (error) {
      if (!(error instanceof PdfError)) throw error;
      scan.report.add("unreadable", { area: "text", page });
      // ほかのページで同じ資源を使っているか確かめられない。
      return;
    }
  }
  finishProperties(scan, properties, complete);
  for (const change of pending) {
    const { streams, page, data, sites } = change;
    if (streams.some(s => count.get(s) !== 1 || !scan.writable(s) || (!complete && s.dict.get("Subtype")))) {
      for (const at of sites) scan.report.add("shared", at);
      continue;
    }
    // §7.8.2。複数の辞書を消さず、先頭に内容をまとめ残りは空にする。
    // /StructParents などを持つストリームは、印とストリームの対応が変わるのでまとめない。
    if (streams.length > 1 && streams.some(s => [...s.dict.map.keys()].some(key =>
      !["Length", "Filter", "DecodeParms", "DL"].includes(key)))) {
      for (const at of sites) scan.report.add("unsupported", at);
      continue;
    }
    streams.forEach((stream, i) => scan.replaceStream(stream, i === 0 ? data : new Uint8Array()));
    for (const site of sites) scan.report.add("hidden", site);
    let omitted = scan.touchedPages.get(page);
    if (!omitted) scan.touchedPages.set(page, omitted = new Set());
    for (const index of change.omit) omitted.add(index);
  }
}

function contains(omit: ReadonlySet<number>, run: TextRun): boolean {
  for (let i = run.first; i < run.first + run.count; i++) if (omit.has(i)) return true;
  return false;
}

/** 送ったつもりでは確定しない。保存し、読み返した残りの字をすべて照合する。 */
export function checkPositions(scan: Scan, next: PdfDocument): void {
  if (!scan.touchedPages.size) return;
  const source = new TextExtractor(scan.doc);
  const result = new TextExtractor(next);
  const pages = next.getPages();
  for (const [page, omitted] of scan.touchedPages) {
    const before = source.page(scan.pages[page]!.dict);
    const after = result.page(pages[page]!.dict);
    if (!same(before, after, omitted)) throw new PdfError("removal would change other text");
  }
}

function same(before: PageText, after: PageText, omitted: ReadonlySet<number>): boolean {
  if (!after.complete || after.problems.length || after.executions.some(e => e.guessed)) return false;
  let n = 0;
  for (const [i, a] of before.chars.entries()) {
    if (omitted.has(i)) continue;
    const b = after.chars[n++];
    if (!b || a.text !== b.text || a.glyph.code !== b.glyph.code || a.glyph.length !== b.glyph.length ||
        a.font.name !== b.font.name || a.renderMode !== b.renderMode || a.hidden !== b.hidden ||
        a.fillAlpha !== b.fillAlpha || a.strokeAlpha !== b.strokeAlpha ||
        !a.matrix.every((x, j) => Math.abs(x - b.matrix[j]!) <= 1e-8)) return false;
  }
  return n === after.chars.length;
}
