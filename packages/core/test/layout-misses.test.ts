// 研究用の道具：行・段落の推定が、構造タグの段落と食い違うところを書き出す（ふだんは走らない）。
// 使い方：LAYOUT_MISSES=prefilled_f1040.pdf,issue16500.pdf [PAGES=2] [OUT=書き出す先。既定は一時フォルダの layout-misses.txt] npx vitest run layout-misses
// 正解の段落（T[番号] と、その字）ごとに、こちらの段落の行を並べる（行の文字列・行の向きの範囲・位置・字の大きさ）。
// 1つの正解の段落がこちらの複数の段落に分かれていれば「分けすぎ」、こちらの段落が複数の正解の字を持てば「まとめすぎ」。
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
import { PdfDocument, TextExtractor, layoutText, loadPredefined } from "../src";
import { passwords, pdfDir } from "./helpers/corpus";
import { charKey, pageBounds, structParagraphs } from "./helpers/structure";

const files = (process.env.LAYOUT_MISSES ?? "").split(",").filter((f) => f);

it.skipIf(files.length === 0)("writes where lines and paragraphs differ from the tagged structure", async () => {
  await loadPredefined("all");
  const pw = passwords();
  const out: string[] = [];
  for (const f of files) {
    const password = pw.get(f);
    const doc = PdfDocument.load(new Uint8Array(readFileSync(join(pdfDir, f))), password ? { password } : {});
    const owner = new Map<string, number>();
    structParagraphs(doc).forEach((p, i) => {
      for (const k of p) owner.set(k, i);
    });
    const ex = new TextExtractor(doc);
    doc
      .getPages()
      .slice(0, Number(process.env.PAGES ?? 1))
      .forEach((page, pi) => {
        const t = ex.page(page.dict);
        const layout = layoutText(t.chars, { bounds: pageBounds(doc, page.dict), shapes: t.shapes });
        const ours = new Map<number, number>();
        layout.paragraphs.forEach((p, i) => {
          for (const l of p.lines) for (const c of l.chars) ours.set(c, i);
        });
        const truth = new Map<number, number[]>();
        const mixed = new Map<number, Set<number>>();
        t.chars.forEach((c, i) => {
          if (/^\s+$/u.test(c.text)) return;
          const k = charKey(c, page.ref!);
          const p = k === null ? undefined : owner.get(k);
          if (p === undefined) return;
          (truth.get(p) ?? truth.set(p, []).get(p)!).push(i);
          const o = ours.get(i) ?? -1;
          (mixed.get(o) ?? mixed.set(o, new Set()).get(o)!).add(p);
        });
        out.push(`######## ${f} page ${pi + 1}`);
        for (const [p, cs] of truth) {
          const os = new Set(cs.map((c) => ours.get(c) ?? -1));
          if (os.size === 1 && [...os].every((o) => o !== -1 && mixed.get(o)!.size === 1)) continue;
          out.push(`T[${p}] ${cs.map((c) => t.chars[c]!.text).join("").slice(0, 120)}`);
          for (const o of os) {
            if (o === -1) out.push("   (行にない)");
            else
              out.push(
                layout.paragraphs[o]!.lines.map((l) => `   | ${l.text.slice(0, 110)} (${l.start.toFixed(0)}-${l.end.toFixed(0)} @${l.position.toFixed(1)} s${l.size.toFixed(1)})`).join("\n") + "\n   ¶",
              );
          }
        }
      });
  }
  writeFileSync(process.env.OUT ?? join(tmpdir(), "layout-misses.txt"), out.join("\n"));
}, 600_000);
