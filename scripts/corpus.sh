#!/usr/bin/env bash
# 検証用の実在のPDF（pdf.js のテスト用PDF）を、決まったコミットで取ってくる。gate の前に呼ぶ。
# 置き場所は PDF_CORPUS_DIR（既定はリポジトリ直下の .corpus/、git の管理外）。すでに同じコミットなら何もしない。
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
sources="$root/packages/core/test/corpus/sources.json"
repo=$(node -p "require(process.argv[1]).pdfjs.repo" "$sources")
commit=$(node -p "require(process.argv[1]).pdfjs.commit" "$sources")
dest="${PDF_CORPUS_DIR:-$root/.corpus}/pdfjs"
if [ -f "$dest/.commit" ] && [ "$(cat "$dest/.commit")" = "$commit" ]; then exit 0; fi
rm -rf "$dest"
mkdir -p "$dest"
git -C "$dest" init -q
git -C "$dest" config gc.auto 0
git -C "$dest" config maintenance.auto false
git -C "$dest" remote add origin "$repo"
git -C "$dest" sparse-checkout set --no-cone 'test/pdfs/*.pdf' 'test/test_manifest.json'
git -C "$dest" fetch -q --depth 1 --filter=blob:none origin "$commit"
git -C "$dest" checkout -q FETCH_HEAD
echo "$commit" > "$dest/.commit"
echo "corpus: pdf.js $commit ($(ls "$dest/test/pdfs" | wc -l) files)"
