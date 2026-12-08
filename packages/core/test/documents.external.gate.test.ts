// 対象の文書（官公庁が Office・一太郎・InDesign などから書き出した書類と書式。test/corpus/documents.json）の読み書き。
// 中身は pdf.js のコーパスと同じ（helpers/corpus.ts の corpusShard）。基準は test/corpus/documents-pdfjs-0.tsv
import { DOCUMENTS_CORPUS, corpusShard } from "./helpers/corpus";

corpusShard(0, 1, DOCUMENTS_CORPUS);
