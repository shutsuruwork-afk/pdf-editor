// 対象の文書（官公庁が Office・一太郎・InDesign などから書き出した書類と書式。packages/core/test/corpus/documents.json）を、
// 元の URL から取る。sha256 で確かめ、合わなければ失敗する（元のファイルが差し替わったら、一覧を直す）。
//   node scripts/documents.mts fetch   … ${PDF_CORPUS_DIR:-.corpus}/documents/ に取る（あれば取らない）
// 取るのは curl（HTTPS_PROXY を読む。Node の fetch は読まない環境がある）。写しはリポジトリに置かない。
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const documentsDir = join(process.env.PDF_CORPUS_DIR ?? join(root, ".corpus"), "documents");
const manifestPath = join(root, "packages", "core", "test", "corpus", "documents.json");

export interface TargetDocument {
  readonly file: string;
  readonly url: string;
  readonly sha256: string;
}

export const documents = (): readonly TargetDocument[] => (JSON.parse(readFileSync(manifestPath, "utf8")) as { documents: TargetDocument[] }).documents;

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

function get(d: TargetDocument): void {
  const path = join(documentsDir, d.file);
  if (existsSync(path) && sha256(path) === d.sha256) return;
  const part = `${path}.part`;
  for (let attempt = 0; ; attempt++) {
    const r = spawnSync("curl", ["-sSfL", "--retry", "3", "--max-time", "300", "-A", "pdf-editor test corpus", "-o", part, d.url], { stdio: ["ignore", "ignore", "pipe"] });
    if (r.status === 0 && sha256(part) === d.sha256) {
      renameSync(part, path);
      return;
    }
    rmSync(part, { force: true });
    if (attempt >= 2) throw new Error(`${d.url}: ${r.status === 0 ? `the sha256 is not ${d.sha256}` : r.stderr.toString().trim()}`);
  }
}

export function fetchDocuments(): void {
  mkdirSync(documentsDir, { recursive: true });
  for (const d of documents()) get(d);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv[2] !== "fetch") {
    console.error("usage: node scripts/documents.mts fetch");
    process.exit(2);
  }
  fetchDocuments();
  console.log(`documents: ${documents().length} in ${documentsDir}`);
}
