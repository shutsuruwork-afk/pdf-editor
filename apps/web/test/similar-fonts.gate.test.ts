// 同梱の書体の目録（src/edit/similar-fonts.json）が、同梱の書体（scripts/fonts.mts が取るもの）から作ったものと同じか。
// 目録は、書体のファイルを読まずに似た書体の候補を絞るのに使う（core の similarSignature）。書体を変えたら作り直す：
//   UPDATE_SIMILAR_FONTS=1 GATE=1 pnpm --filter @pdf-editor/web test similar-fonts
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SimilarFont, parseSfnt, sfntNames, similarSignature } from "@pdf-editor/core";

const repo = fileURLToPath(new URL("../../..", import.meta.url));
const fontsDir = join(process.env.PDF_CORPUS_DIR ?? join(repo, ".corpus"), "fonts");
const indexPath = fileURLToPath(new URL("../src/edit/similar-fonts.json", import.meta.url));

describe("the index of the bundled similar typefaces", () => {
  it("is made from the bundled fonts", () => {
    expect(existsSync(fontsDir), "同梱の書体がない：node scripts/fonts.mts fetch").toBe(true);
    const fonts = readdirSync(fontsDir)
      .sort()
      .flatMap((d) =>
        readdirSync(join(fontsDir, d))
          .filter((f) => f.endsWith(".ttf"))
          .sort()
          .map((f) => {
            const sfnt = parseSfnt(new Uint8Array(readFileSync(join(fontsDir, d, f))));
            return similarSignature(new SimilarFont(`${d}/${f}`, sfntNames(sfnt).family ?? f.replace(/\.ttf$/, ""), sfnt));
          }),
      );
    // 書体ごとに1行（差分を読みやすく）
    const text = `{"fonts": [\n${fonts.map((f) => JSON.stringify(f)).join(",\n")}\n]}\n`;
    if (process.env.UPDATE_SIMILAR_FONTS === "1") writeFileSync(indexPath, text);
    expect(fonts.length).toBeGreaterThan(20);
    expect(text).toBe(existsSync(indexPath) ? readFileSync(indexPath, "utf8") : "");
  });
});
