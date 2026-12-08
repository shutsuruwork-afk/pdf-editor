#!/usr/bin/env bash
# 検証用の実在のPDF（pdf.js のテスト用PDF）と、突き合わせに使う pdf.js の表（エンコーディング・グリフ名・標準14書体の字幅・
# CFF の表・TrueType の Mac のグリフ名）と、同梱する書体（scripts/fonts.mts）を、
# 決まったコミットで取ってくる。フォントの表の元データ（packages/core/scripts/font-data.ts）、CJK の CMap・CID → Unicode の
# 元データ（packages/core/scripts/cmap-data.ts）、双方向の文字の表の元データと適合テスト（packages/core/scripts/bidi-data.ts）
# も取る。対象の文書（官公庁の書類と書式：scripts/documents.mts）も取る。gate の前に呼ぶ。
# 置き場所は PDF_CORPUS_DIR（既定はリポジトリ直下の .corpus/、git の管理外）。すでに同じものがあれば何もしない。
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
sources="$root/packages/core/test/corpus/sources.json"
repo=$(node -p "require(process.argv[1]).pdfjs.repo" "$sources")
commit=$(node -p "require(process.argv[1]).pdfjs.commit" "$sources")
dest="${PDF_CORPUS_DIR:-$root/.corpus}/pdfjs"
paths=('test/pdfs/*.pdf' 'test/test_manifest.json' '/src/core/encodings.js' '/src/core/glyphlist.js' '/src/core/metrics.js'
       '/src/core/cff_parser.js' '/src/core/charsets.js' '/src/core/fonts_utils.js')
want="$commit ${paths[*]}"
node "$root/packages/core/scripts/font-data.ts" fetch
node "$root/packages/core/scripts/cmap-data.ts" fetch
node "$root/packages/core/scripts/bidi-data.ts" fetch
node "$root/scripts/fonts.mts" fetch
node "$root/scripts/documents.mts" fetch
if [ -f "$dest/.commit" ] && [ "$(cat "$dest/.commit")" = "$want" ]; then exit 0; fi
rm -rf "$dest"
mkdir -p "$dest"
git -C "$dest" init -q
git -C "$dest" config gc.auto 0
git -C "$dest" config maintenance.auto false
git -C "$dest" remote add origin "$repo"
git -C "$dest" sparse-checkout set --no-cone "${paths[@]}"
git -C "$dest" fetch -q --depth 1 --filter=blob:none origin "$commit"
git -C "$dest" checkout -q FETCH_HEAD
echo "$want" > "$dest/.commit"
echo "corpus: pdf.js $commit ($(ls "$dest/test/pdfs" | wc -l) files)"
