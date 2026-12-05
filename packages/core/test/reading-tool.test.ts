// 研究用の道具：「見ている人の読み取り」の正解を作る（ふだんは走らない）。手順は test/reading/CLAUDE.md。
//   READING=render PAGES=<ファイル>:<ページ>,… DIR=<作業フォルダ> npx vitest run reading-tool
//     読み手に渡す画（DIR/img/<id>.png：ページ全体、<id>-a.png・<id>-b.png：半分ずつの拡大）と、対応表（DIR/pages.json）を作る。
//     ファイルは、コーパスのファイル名か、fixture:<名前>（test/fixtures/layout。Chromium の組版の正解と比べる）。
//   READING=align DIR=<作業フォルダ> READERS=<読み手,…> [WRITE=1] npx vitest run reading-tool
//     読み手の答え（DIR/<読み手>/<id>.json）をページの字に結び付け、読み手どうし・Chromium の正解・構造タグ・今の推定と
//     比べて DIR/report.txt に書く。WRITE=1 なら、コーパスのページの正解を test/corpus/reading/ に書く。
//     DIR/view/<id>.svg は、正解の段落（色の枠）・どちらとも言える切れ目（赤の線）・読まれなかった字（赤の×）を画に重ねたもの。
// 画は poppler（pdftoppm）で描く。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { PdfDocument, TextExtractor, inherited, layoutText, loadPredefined, type TextChar } from "../src";
import { passwords, pdfDir } from "./helpers/corpus";
import { align, calibrate, combine, indices, labelName, labelsDir, labelsOf, labelsText, sameGroups, score, type Aligned, type PageLabels, type Reading } from "./helpers/reading";
import { charKey, pageBounds, structParagraphs } from "./helpers/structure";

const mode = process.env.READING ?? "";
const dir = process.env.DIR ?? "";
const fixtures = fileURLToPath(new URL("./fixtures/layout/", import.meta.url));

interface Entry {
  readonly id: string;
  readonly file: string;
  readonly page: number;
}

const pathOf = (file: string) => (file.startsWith("fixture:") ? `${fixtures}${file.slice(8)}.pdf` : join(pdfDir, file));

function open(file: string, pw: Map<string, string>) {
  const password = pw.get(file);
  return { doc: PdfDocument.load(new Uint8Array(readFileSync(pathOf(file))), password ? { password } : {}), password };
}

/** ページの枠（ユーザー空間）と回転 */
function frame(doc: PdfDocument, page: ReturnType<PdfDocument["getPages"]>[number]) {
  const box = pageBounds(doc, page.dict) ?? [0, 0, 612, 792];
  const r = doc.resolve(inherited(doc, page.dict, "Rotate"));
  const rotate = typeof r === "number" && Number.isFinite(r) ? (((Math.round(r / 90) * 90) % 360) + 360) % 360 : 0;
  const [w, h] = rotate % 180 === 0 ? [box[2] - box[0], box[3] - box[1]] : [box[3] - box[1], box[2] - box[0]];
  /** ユーザー空間 → 描いた画（左上が原点、単位は pt） */
  const toView = (x: number, y: number): [number, number] => {
    const [u, v] = [x - box[0], box[3] - y];
    const [bw, bh] = [box[2] - box[0], box[3] - box[1]];
    return rotate === 90 ? [bh - v, u] : rotate === 180 ? [bw - u, bh - v] : rotate === 270 ? [v, bw - u] : [u, v];
  };
  return { box, w, h, toView };
}

const EDGE = 1500;

it.skipIf(mode !== "render")("renders the pages a reader will look at", async () => {
  const pw = passwords();
  mkdirSync(join(dir, "img"), { recursive: true });
  const entries: Entry[] = (process.env.PAGES ?? "").split(",").filter((x) => x).map((x, i) => {
    const at = x.lastIndexOf(":");
    return { id: `p${String(i + 1).padStart(2, "0")}`, file: x.slice(0, at), page: Number(x.slice(at + 1)) };
  });
  for (const e of entries) {
    const { doc, password } = open(e.file, pw);
    const page = doc.getPages()[e.page - 1]!;
    const { w, h } = frame(doc, page);
    const run = (args: string[], out: string) => {
      const r = spawnSync("pdftoppm", [...(password ? ["-upw", password] : []), "-cropbox", "-png", "-singlefile", "-f", String(e.page), "-l", String(e.page), ...args, pathOf(e.file), join(dir, "img", out)]);
      expect(r.status, `${e.file}: ${r.stderr}`).toBe(0);
    };
    run(["-scale-to", String(EDGE)], e.id);
    // 半分ずつ（長い辺を2つに。12% ずつ重ねる）を、その長い辺が EDGE になる大きさで
    const tall = h >= w;
    const part = 0.56 * Math.max(w, h);
    const dpi = (EDGE / Math.max(part, Math.min(w, h))) * 72;
    const px = (pt: number) => Math.round((pt * dpi) / 72);
    for (const [suffix, from] of [["a", 0], ["b", Math.max(w, h) - part]] as const)
      run(["-r", dpi.toFixed(3), "-x", String(tall ? 0 : px(from)), "-y", String(tall ? px(from) : 0), "-W", String(tall ? px(w) : px(part)), "-H", String(tall ? px(part) : px(h))], `${e.id}-${suffix}`);
  }
  writeFileSync(join(dir, "pages.json"), `${JSON.stringify(entries, null, 1)}\n`);
}, 600_000);

const pct = (a: number, b: number) => (b === 0 ? "-" : `${((100 * a) / b).toFixed(1)}%`);

/** 段落の字の集まりどうしを比べる：a の段落のうち、b の1つの段落とちょうど同じ字のもの（どちらも読んだ字だけで） */
it.skipIf(mode !== "align")("binds the readers' answers to the page, and compares them", async () => {
  await loadPredefined("all");
  const pw = passwords();
  const readers = (process.env.READERS ?? "").split(",").filter((x) => x);
  const entries = JSON.parse(readFileSync(join(dir, "pages.json"), "utf8")) as Entry[];
  const out: string[] = [];
  const table: string[] = [];
  mkdirSync(join(dir, "view"), { recursive: true });
  if (process.env.WRITE === "1") mkdirSync(labelsDir, { recursive: true });
  const total = { fixture: readers.map(() => ({ paragraphs: 0, same: 0, lines: 0, sameLines: 0, wrong: 0, unsure: 0 })), pair: { paragraphs: 0, same: 0 }, tags: { paragraphs: 0, same: 0 } };
  for (const e of entries) {
    const { doc } = open(e.file, pw);
    const page = doc.getPages()[e.page - 1]!;
    const { chars, shapes } = new TextExtractor(doc).page(page.dict);
    const bounds = pageBounds(doc, page.dict);
    const text = (cs: readonly number[]) => cs.map((c) => chars[c]!.text).join("");
    out.push(`######## ${e.id} ${e.file} page ${e.page}`);
    const aligned: Aligned[] = [];
    const who: string[] = [];
    for (const r of readers) {
      const path = join(dir, r, `${e.id}.json`);
      if (!existsSync(path)) continue;
      const a = align(chars, JSON.parse(readFileSync(path, "utf8")) as Reading, bounds);
      aligned.push(a);
      who.push(r);
      const lines = a.paragraphs.reduce((n, p) => n + p.lines.length, 0);
      out.push(`[${r}] 段落 ${a.paragraphs.length}・行 ${lines}（見つからない行 ${a.missed.length}）・読まれなかった字 ${a.unread.length}/${a.inks}`);
      if (a.deciphered) out.push(`   抽出した文字が見えている字と違う書体：書き起こしから ${a.deciphered} 字を解読した`);
      for (const m of a.missed) out.push(`   見つからない行 ¶${m.paragraph} ${m.line}: ${m.text}${m.by.length ? `\n      （字を先に取った行：${m.by.join(" ／ ")}）` : ""}`);
      if (a.unread.length) out.push(`   読まれなかった字: ${text(a.unread).slice(0, 300)}`);
    }
    if (aligned.length === 0) continue;
    const row = [e.id, e.file, String(e.page)];
    // Chromium の組版の正解（分かっている答え）と比べる
    if (e.file.startsWith("fixture:")) {
      const truth = align(chars, JSON.parse(readFileSync(`${fixtures}${e.file.slice(8)}.json`, "utf8")) as Reading, bounds);
      const want = truth.paragraphs.map((p) => p.lines.flatMap((l) => l ?? []));
      aligned.forEach((a, i) => {
        const got = a.paragraphs.filter((p) => p.lines.every((l) => l)).map((p) => p.lines.flatMap((l) => l!));
        // どちらかが迷った（M）切れ目は「どちらとも言える」。迷いなしに逆（JS・SJ）なら、読み違い
        const k = calibrate(truth, a);
        const soft = combine([truth, a]).links.map((l) => l[2]).filter((v) => v !== "JS" && v !== "SJ");
        out.push(`[${who[i]}] Chromium の正解と同じ段落 ${k.same}/${k.paragraphs}・行 ${k.sameLines}/${k.lines}・判断の違う切れ目 ${k.wrong}（ほかに、どちらかが迷った切れ目 ${k.unsure}：${soft.join(" ")}）`);
        const t = total.fixture[readers.indexOf(who[i]!)]!;
        for (const key of ["paragraphs", "same", "lines", "sameLines", "wrong", "unsure"] as const) t[key] += k[key];
        row.push(`${who[i]}:${k.same}/${k.paragraphs}`);
        // 違うところ
        const inGot = new Map<number, number>();
        got.forEach((p, k) => p.forEach((c) => inGot.set(c, k)));
        want.forEach((p) => {
          const owners = [...new Set(p.map((c) => inGot.get(c) ?? -1))];
          if (owners.length === 1 && owners[0] !== -1 && got[owners[0]!]!.length === p.length) return;
          out.push(`   正解 ¶ ${text(p).slice(0, 80)}`);
          for (const o of owners) out.push(o === -1 ? "      （読まれていない）" : `      読み手 ¶ ${text(got[o]!).slice(0, 80)}`);
        });
      });
    }
    const c = combine(aligned);
    const labels = labelsOf(e.file, e.page, chars, who, aligned[0]!.inks, c);
    out.push(`正解：段落 ${c.paragraphs.length}（行の分け方が違う ${c.paragraphs.filter((p) => p.unsureLines).length}）・どちらとも言える切れ目 ${c.links.length}・字 ${c.covered}/${aligned[0]!.inks}`);
    c.agreement.forEach((a, i) => out.push(`   [${who[i]}] 全員と同じ段落 ${a.same}/${a.paragraphs}`));
    if (aligned.length > 1) {
      total.pair.paragraphs += c.agreement[0]!.paragraphs;
      total.pair.same += c.agreement[0]!.same;
    }
    for (const [a, b, votes] of c.links) out.push(`   切れ目 ${votes}: 「${text(c.paragraphs[a]!.lines.flat()).slice(-50)}」｜「${text(c.paragraphs[b]!.lines.flat()).slice(0, 50)}」`);
    for (const p of c.paragraphs.filter((x) => x.unsureLines)) out.push(`   行の分け方が違う: ${text(p.lines.flat()).slice(0, 80)}`);
    // 構造タグの段落と比べる（タグのあるページ）
    const tagged = new Map<number, number[]>();
    const owner = new Map<string, number>();
    structParagraphs(doc).forEach((p, i) => {
      for (const k of p) owner.set(k, i);
    });
    const covered = new Set(c.paragraphs.flatMap((p) => p.lines.flat()));
    chars.forEach((ch, i) => {
      if (!covered.has(i) || !page.ref) return;
      const key = charKey(ch, page.ref);
      const p = key === null ? undefined : owner.get(key);
      if (p !== undefined) (tagged.get(p) ?? tagged.set(p, []).get(p)!).push(i);
    });
    if (tagged.size) {
      const [same, n] = sameGroups([...tagged.values()], c.paragraphs.map((p) => p.lines.flat()));
      out.push(`構造タグの段落のうち、読み取りの段落と同じもの ${same}/${n}`);
      total.tags.paragraphs += n;
      total.tags.same += same;
      row.push(`tags:${same}/${n}`);
    }
    // 今の推定と比べる
    const layout = layoutText(chars, { bounds, shapes });
    const s = score(layout, labels);
    out.push(`推定：段落 ${s.paragraphs}・一致 ${s.exact}・別の読み方として一致 ${s.open}・分けすぎ ${s.split}・まとめすぎ ${s.merged}・行 ${s.lineExact}/${s.lines}`);
    const ours = new Map<number, number>();
    layout.paragraphs.forEach((p, i) => p.lines.forEach((l) => l.chars.forEach((ch) => ours.set(ch, i))));
    c.paragraphs.forEach((p, i) => {
      const cs = p.lines.flat();
      const found = [...new Set(cs.map((ch) => ours.get(ch) ?? -1))];
      const one = found.length === 1 && found[0] !== -1 ? layout.paragraphs[found[0]!]!.lines.flatMap((l) => l.chars).filter((ch) => covered.has(ch)) : null;
      if (one && one.length === cs.length) return;
      out.push(`   正解 ¶${i} ${p.lines.map((l) => text(l)).join(" ⏎ ").slice(0, 160)}`);
      for (const o of found) out.push(o === -1 ? "      （行にない）" : `      推定 ¶ ${layout.paragraphs[o]!.lines.map((l) => l.text).join(" ⏎ ").slice(0, 160)}`);
    });
    row.push(`pieces:${c.paragraphs.length}`, `links:${c.links.length}`, `covered:${c.covered}/${aligned[0]!.inks}`, `layout:${s.exact}+${s.open}/${s.paragraphs}`, `lines:${s.lineExact}/${s.lines}`);
    table.push(row.join("\t"));
    if (process.env.WRITE === "1" && !e.file.startsWith("fixture:")) writeFileSync(join(labelsDir, labelName(e.file, e.page)), labelsText(labels));
    writeFileSync(join(dir, "view", `${e.id}.svg`), view(doc, page, chars, labels, aligned, join(dir, "img", `${e.id}.png`)));
  }
  out.push("######## まとめ");
  readers.forEach((r, i) => {
    const t = total.fixture[i]!;
    if (t.paragraphs) out.push(`[${r}] Chromium の正解と同じ段落 ${t.same}/${t.paragraphs}（${pct(t.same, t.paragraphs)}）・行 ${t.sameLines}/${t.lines}（${pct(t.sameLines, t.lines)}）・判断の違う切れ目 ${t.wrong}・どちらかが迷った切れ目 ${t.unsure}`);
  });
  if (total.pair.paragraphs) out.push(`読み手どうしで同じ段落 ${total.pair.same}/${total.pair.paragraphs}（${pct(total.pair.same, total.pair.paragraphs)}）`);
  if (total.tags.paragraphs) out.push(`構造タグの段落のうち、読み取りと同じもの ${total.tags.same}/${total.tags.paragraphs}（${pct(total.tags.same, total.tags.paragraphs)}）`);
  out.push(...table);
  writeFileSync(join(dir, "report.txt"), `${out.join("\n")}\n`);
}, 600_000);

/** 正解を画に重ねた SVG（確かめる人が見る） */
function view(doc: PdfDocument, page: ReturnType<PdfDocument["getPages"]>[number], chars: readonly TextChar[], labels: PageLabels, aligned: readonly Aligned[], image: string): string {
  const { w, h, toView } = frame(doc, page);
  const at = (i: number) => {
    const c = chars[i]!;
    const m = c.matrix;
    const wd = Math.max(0, c.glyph.width * (c.font.fontMatrix[0] ?? 0.001));
    const pts = [
      [0, c.font.descent],
      [wd, c.font.ascent],
    ].map(([x, y]) => toView(x! * m[0] + y! * m[2] + m[4], x! * m[1] + y! * m[3] + m[5]));
    return [Math.min(pts[0]![0], pts[1]![0]), Math.min(pts[0]![1], pts[1]![1]), Math.max(pts[0]![0], pts[1]![0]), Math.max(pts[0]![1], pts[1]![1])] as const;
  };
  const boxOf = (cs: readonly number[]) => {
    const bs = cs.map(at);
    return [Math.min(...bs.map((b) => b[0])), Math.min(...bs.map((b) => b[1])), Math.max(...bs.map((b) => b[2])), Math.max(...bs.map((b) => b[3]))] as const;
  };
  const parts: string[] = [`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 ${w} ${h}" width="${w * 2}" height="${h * 2}">`, `<image href="file://${image}" x="0" y="0" width="${w}" height="${h}"/>`];
  const boxes = labels.paragraphs.map((p, i) => {
    const hue = (i * 67) % 360;
    const lines = p.lines.map((l) => boxOf(indices(l)));
    for (const b of lines) parts.push(`<rect x="${b[0].toFixed(1)}" y="${b[1].toFixed(1)}" width="${(b[2] - b[0]).toFixed(1)}" height="${(b[3] - b[1]).toFixed(1)}" fill="hsl(${hue} 90% 50% / 0.18)" stroke="hsl(${hue} 90% 35%)" stroke-width="0.4"${p.unsureLines ? ' stroke-dasharray="2 1"' : ""}/>`);
    const all = [Math.min(...lines.map((b) => b[0])), Math.min(...lines.map((b) => b[1])), Math.max(...lines.map((b) => b[2])), Math.max(...lines.map((b) => b[3]))] as const;
    parts.push(`<rect x="${(all[0] - 1).toFixed(1)}" y="${(all[1] - 1).toFixed(1)}" width="${(all[2] - all[0] + 2).toFixed(1)}" height="${(all[3] - all[1] + 2).toFixed(1)}" fill="none" stroke="hsl(${hue} 90% 35%)" stroke-width="0.8"/>`);
    return all;
  });
  for (const [a, b] of labels.links) {
    const [p, q] = [boxes[a]!, boxes[b]!];
    parts.push(`<line x1="${((p[0] + p[2]) / 2).toFixed(1)}" y1="${((p[1] + p[3]) / 2).toFixed(1)}" x2="${((q[0] + q[2]) / 2).toFixed(1)}" y2="${((q[1] + q[3]) / 2).toFixed(1)}" stroke="red" stroke-width="1.5"/>`);
  }
  const covered = new Set(labels.paragraphs.flatMap((p) => p.lines.flatMap(indices)));
  for (const i of new Set(aligned.flatMap((a) => [...a.unread, ...a.paragraphs.flatMap((p) => p.lines.flatMap((l) => l ?? []))]))) {
    if (covered.has(i)) continue;
    const b = at(i);
    parts.push(`<path d="M${b[0].toFixed(1)} ${b[1].toFixed(1)} L${b[2].toFixed(1)} ${b[3].toFixed(1)} M${b[0].toFixed(1)} ${b[3].toFixed(1)} L${b[2].toFixed(1)} ${b[1].toFixed(1)}" stroke="red" stroke-width="0.5"/>`);
  }
  parts.push("</svg>");
  return parts.join("\n");
}
