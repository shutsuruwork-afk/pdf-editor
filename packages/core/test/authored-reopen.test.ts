// 前のビルドで作った作成PDFを、今のビルドで開き直せる（テスト用の小さな書体。check で毎回走る）。
// 失敗したら：作成側の出力のバイト列が変わった。旧版の作り方と書体の版を残して開けるようにする
// （docs/design/architecture.md の「作ったPDFを守る」）。作例を作り直して通さない。
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "vitest";
import { authoredDir, authoredFixtures, expectReopens, writeAuthoredFixtures } from "./helpers/authored-fixtures";
import { proofFace } from "./helpers/author";

const write = process.env.AUTHORED_FIXTURE_BUILD;
const font = join(authoredDir, "proof.ttf");

describe("authored PDFs made by an earlier build", () => {
  it.runIf(!!write)("writes this build's fixtures (AUTHORED_FIXTURE_BUILD=<commit>)", () => {
    // 原稿と編集に出てくる字をすべて持つ（足りない字は作成が断る）
    const used = readFileSync(join(authoredDir, "draft.json"), "utf8").replace(/[\x00-\x7f\s]/g, "");
    writeFileSync(font, proofFace(used));
    writeAuthoredFixtures("proof", write!, { body: new Uint8Array(readFileSync(font)) });
  });
  for (const entry of authoredFixtures("proof")) {
    it(`reopens ${entry.name}`, () => expectReopens(entry, { body: new Uint8Array(readFileSync(font)) }));
  }
});
