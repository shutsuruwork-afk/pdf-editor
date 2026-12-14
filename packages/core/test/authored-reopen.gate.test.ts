// 前のビルドで作った作成PDF（同梱の書体）を、今のビルドで開き直せる。書体の版が変わっても気づく。
// 書体は scripts/corpus.sh が取る固定の版（.corpus/fonts。作成画面・author.mjs と同じ3つ）。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";
import { authoredFixtures, expectReopens, writeAuthoredFixtures } from "./helpers/authored-fixtures";

const corpus = process.env.PDF_CORPUS_DIR ?? fileURLToPath(new URL("../../../.corpus", import.meta.url));
const face = (path: string) => new Uint8Array(readFileSync(join(corpus, "fonts", path)));
const fonts = () => ({
  body: face("bizudgothic/BIZUDGothic-Regular.ttf"),
  bold: face("bizudgothic/BIZUDGothic-Bold.ttf"),
  serif: face("bizudpmincho/BIZUDPMincho-Regular.ttf"),
});
const write = process.env.AUTHORED_FIXTURE_BUILD;

describe("authored PDFs made by an earlier build, with the bundled typefaces", () => {
  it.runIf(!!write)("writes this build's fixtures (AUTHORED_FIXTURE_BUILD=<commit>)", () => {
    writeAuthoredFixtures("biz", write!, fonts());
  });
  for (const entry of authoredFixtures("biz")) {
    it(`reopens ${entry.name}`, { timeout: 120_000 }, () => expectReopens(entry, fonts()));
  }
});
