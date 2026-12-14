// 作成PDFの固定作例（test/fixtures/authored/）。前のビルドで作ったPDFを、今のビルドで開き直せるかを確かめる。
// 作例は作り直さない。出力のバイト列が変わる変更をしたら、新しいビルドの作例を足す（README.md）。
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { AuthorSession, PdfDocument, type AuthorAssets, type AuthorDraft, type AuthorOperation, type AuthorResult } from "../../src";

export const authoredDir = fileURLToPath(new URL("../fixtures/authored/", import.meta.url));

interface Recipe { draft: AuthorDraft; edit: AuthorOperation[]; photo: string }
function recipe(): Recipe {
  return JSON.parse(readFileSync(join(authoredDir, "draft.json"), "utf8"));
}
function ok<T>(r: AuthorResult<T>): T {
  if (!r.ok) throw Error(JSON.stringify(r.issue));
  return r.value;
}

/** 書体の組の名前（proof：テスト用の小さな書体／biz：同梱の書体）ごとの作例 */
export function authoredFixtures(set: "proof" | "biz") {
  return readdirSync(authoredDir)
    .filter((f) => f.endsWith(`-${set}-v1.pdf`) || f.endsWith(`-${set}-v2.pdf`))
    .sort()
    .map((f) => ({ name: f, pdf: join(authoredDir, f), model: join(authoredDir, f.replace(/\.pdf$/, ".json")) }));
}

/** 今のビルドで作例を作る（v1：原稿から作った版、v2：編集を一つ反映した版）。足すときだけ使う */
export function writeAuthoredFixtures(set: "proof" | "biz", build: string, fonts: NonNullable<AuthorAssets["fonts"]>) {
  const r = recipe();
  const images = { photo: Uint8Array.from(Buffer.from(r.photo, "base64")) };
  const first = ok(AuthorSession.create(r.draft, { fonts, images }));
  const v1 = first.save();
  const model1 = first.model();
  const second = ok(AuthorSession.open(v1, { fonts }));
  ok(second.apply({ base: second.inspect().revision, ops: r.edit }));
  for (const [v, bytes, model] of [["v1", v1, model1], ["v2", second.save(), second.model()]] as const) {
    const name = `${build}-${set}-${v}`;
    if (existsSync(join(authoredDir, name + ".pdf"))) throw Error(`${name}.pdf はもうある（作例は作り直さない）`);
    writeFileSync(join(authoredDir, name + ".pdf"), bytes);
    writeFileSync(join(authoredDir, name + ".json"), JSON.stringify(model, null, 1) + "\n");
  }
}

/** 作例を開き直し、原稿・ページ数が作ったときのままで、保存し直すと同じバイト列になることを確かめる */
export function expectReopens(entry: { name: string; pdf: string; model: string }, fonts: NonNullable<AuthorAssets["fonts"]>) {
  const bytes = new Uint8Array(readFileSync(entry.pdf));
  const opened = AuthorSession.open(bytes, { fonts });
  expect(opened.ok ? null : opened.issue, `${entry.name} を今のビルドで開き直せない`).toBeNull();
  if (!opened.ok) return;
  const s = opened.value;
  expect(s.model(), `${entry.name} の原稿`).toEqual(JSON.parse(readFileSync(entry.model, "utf8")));
  expect(Buffer.from(s.save()).equals(Buffer.from(bytes)), `${entry.name} を保存し直したバイト列`).toBe(true);
  expect(PdfDocument.load(bytes).getPages().length).toBe(s.inspect().layout.pages);
}
